// T-752 / T-755: receipt cleanup is the part of revocation that is NOT
// authority. The fence already refuses the message; this loop only removes
// stale proofs from SAIPEN's active namespace and preserves records that a real
// Source consumed concurrently.
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  writeAtomicJsonFile,
  type AtomicFileDeps,
} from "./operator-ingress-atomic-file.js";
import type {
  OperatorIngressRevocationFailure,
  OperatorIngressRevocationOptions,
} from "./operator-ingress-revocation.js";

export type ReceiptCleanupDeps = AtomicFileDeps & {
  exists: (path: string) => boolean;
  readdir: typeof readdir;
  readFile: typeof readFile;
  rename: typeof rename;
  sleep: (ms: number) => Promise<void>;
};

export interface ReceiptCleanupOutcome {
  scanned: number;
  matched: number;
  revokedIngressIds: string[];
  consumedIngressIds: string[];
  failures: OperatorIngressRevocationFailure[];
  /** The receipt directory could not even be listed; the fence still stands. */
  enumerateFailed: boolean;
}

export function operatorIngressCacheDir(projectPath: string): string {
  return join(projectPath, ".saipen", "cache", "ingress");
}

/** Matching receipts are moved here; SAIPEN only globs `ingress/*.json`. */
export function operatorIngressQuarantineDir(projectPath: string, messageId: string): string {
  const digest = createHash("sha256").update(messageId, "utf8").digest("hex");
  return join(projectPath, ".saipen", "cache", "ingress-quarantine", digest);
}

function ingressIdOf(data: Record<string, unknown>, name: string): string {
  return typeof data.ingress_id === "string" && data.ingress_id.trim()
    ? data.ingress_id.trim()
    : name.replace(/\.json$/u, "");
}

/**
 * A receipt that was genuinely consumed by a Source is evidence of admission,
 * not a stale authorization. A receipt whose consumed_by marker is our own
 * cancellation/supersession tombstone is already revoked.
 */
function isLegitimatelyConsumed(data: Record<string, unknown>): boolean {
  if (data.consumed !== true) return false;
  if (data.revoked === true) return false;
  const consumedBy = typeof data.consumed_by === "string" ? data.consumed_by : "";
  return (
    Boolean(consumedBy) &&
    !consumedBy.startsWith("cancelled:") &&
    !consumedBy.startsWith("superseded:")
  );
}

function isAlreadyRevoked(data: Record<string, unknown>): boolean {
  if (data.revoked === true) return true;
  const consumedBy = typeof data.consumed_by === "string" ? data.consumed_by : "";
  return consumedBy.startsWith("cancelled:") || consumedBy.startsWith("superseded:");
}

/**
 * A supersession may only keep the receipt it actually supersedes. Digest
 * equality alone is not revision identity: the same text can be re-sent as a
 * later revision, and an older revision with that digest must still be revoked.
 */
function supersessionKeepsReceipt(
  data: Record<string, unknown>,
  options: OperatorIngressRevocationOptions,
): boolean {
  const keepRevisionId = options.supersededByRevisionId ?? null;
  const recordRevisionId = typeof data.revision_id === "string" ? data.revision_id : null;
  if (keepRevisionId && recordRevisionId) return recordRevisionId === keepRevisionId;
  return Boolean(options.keepDigest) && data.request_digest === options.keepDigest;
}

function tombstone(
  data: Record<string, unknown>,
  id: string,
  options: OperatorIngressRevocationOptions,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...data,
    consumed: true,
    consumed_by:
      options.reason === "cancelled"
        ? `cancelled:${id}`
        : `superseded:${id}:${options.supersededByRevisionId ?? "next"}`,
    consumed_at: new Date().toISOString(),
    revoked: true,
    revoked_reason: options.reason,
    revoked_at: new Date().toISOString(),
    witness: "revoked",
    ...(options.supersededByRevisionId
      ? { superseded_by_revision: options.supersededByRevisionId }
      : {}),
  };
  // Evidence, never authority: a copied-back quarantine record must not be a
  // verifiable operator proof.
  delete next.operator_origin;
  return next;
}

export async function quarantineRevokedIngressReceipts(
  root: string,
  id: string,
  options: OperatorIngressRevocationOptions,
  deps: ReceiptCleanupDeps,
): Promise<ReceiptCleanupOutcome> {
  const outcome: ReceiptCleanupOutcome = {
    scanned: 0,
    matched: 0,
    revokedIngressIds: [],
    consumedIngressIds: [],
    failures: [],
    enumerateFailed: false,
  };
  const cacheDir = operatorIngressCacheDir(root);
  if (!deps.exists(cacheDir)) return outcome;

  let names: string[];
  try {
    names = await deps.readdir(cacheDir);
  } catch (error) {
    outcome.enumerateFailed = true;
    outcome.failures.push({
      stage: "enumerate",
      path: cacheDir,
      code: "INGRESS_DIRECTORY_UNREADABLE",
      detail: error instanceof Error ? error.message : String(error),
    });
    return outcome;
  }

  outcome.scanned = names.length;
  const revokedIds = new Set<string>();
  const consumedIds = new Set<string>();
  const quarantineDir = operatorIngressQuarantineDir(root, id);
  let quarantineReady = false;

  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const filePath = join(cacheDir, name);
    let data: Record<string, unknown>;
    try {
      const raw = JSON.parse(await deps.readFile(filePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("ingress receipt is not a JSON object");
      }
      data = raw as Record<string, unknown>;
    } catch (error) {
      // Unreadable bytes cannot be proven unrelated to this message. The fence
      // still refuses it at admission if it later turns out to be a match.
      outcome.failures.push({
        stage: "read",
        path: filePath,
        code: "INGRESS_RECEIPT_UNREADABLE",
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const matchesMessage = data.message_id === id || data.delivery_id === id;
    if (!matchesMessage) continue;
    const ingressId = ingressIdOf(data, name);
    if (options.reason === "superseded" && supersessionKeepsReceipt(data, options)) {
      continue;
    }
    if (isLegitimatelyConsumed(data)) {
      consumedIds.add(ingressId);
      continue;
    }
    outcome.matched += 1;
    if (isAlreadyRevoked(data)) {
      revokedIds.add(ingressId);
      continue;
    }

    if (!quarantineReady) {
      try {
        await deps.mkdir(quarantineDir, { recursive: true });
        quarantineReady = true;
      } catch (error) {
        outcome.failures.push({
          stage: "write",
          path: quarantineDir,
          code: "QUARANTINE_DIRECTORY_UNWRITABLE",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let quarantined = false;
    if (quarantineReady) {
      let destination = join(quarantineDir, name);
      if (deps.exists(destination)) {
        destination = join(
          quarantineDir,
          `${name.replace(/\.json$/u, "")}.${Date.now()}.${randomUUID()}.json`,
        );
      }
      for (let attempt = 0; attempt < 3 && !quarantined; attempt += 1) {
        try {
          await deps.rename(filePath, destination);
          quarantined = true;
        } catch (error) {
          if (attempt === 2) {
            outcome.failures.push({
              stage: "write",
              path: filePath,
              code: "INGRESS_RECEIPT_RENAME_FAILED",
              detail: error instanceof Error ? error.message : String(error),
            });
          } else {
            await deps.sleep(10 * (attempt + 1));
          }
        }
      }
      if (quarantined) {
        // A broker may have consumed the receipt between our read and rename.
        // Genuine consumption wins: put the record back instead of rewriting
        // the operator's admitted Source into a cancellation tombstone.
        let after: Record<string, unknown> | null = null;
        try {
          after = JSON.parse(await deps.readFile(destination, "utf8")) as Record<string, unknown>;
          if (isLegitimatelyConsumed(after)) {
            if (!deps.exists(filePath)) {
              await deps.rename(destination, filePath);
            }
            consumedIds.add(ingressId);
            outcome.matched -= 1;
            continue;
          }
        } catch (error) {
          outcome.failures.push({
            stage: "read",
            path: destination,
            code: "QUARANTINED_RECEIPT_UNREADABLE",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await writeAtomicJsonFile(destination, tombstone(after ?? data, id, options), deps);
        } catch (error) {
          outcome.failures.push({
            stage: "write",
            path: destination,
            code: "QUARANTINED_RECEIPT_WRITE_FAILED",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
        revokedIds.add(ingressId);
      }
    }

    if (!quarantined) {
      // Fallback for a locked active path: mark the receipt consumed, strip the
      // sealed origin and persist the reason. Admission is already fenced, but
      // older readers also stop seeing a valid authority proof.
      try {
        await writeAtomicJsonFile(filePath, tombstone(data, id, options), deps);
        revokedIds.add(ingressId);
      } catch (error) {
        outcome.failures.push({
          stage: "write",
          path: filePath,
          code: "INGRESS_RECEIPT_WRITE_FAILED",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  outcome.revokedIngressIds = [...revokedIds];
  outcome.consumedIngressIds = [...consumedIds];
  return outcome;
}

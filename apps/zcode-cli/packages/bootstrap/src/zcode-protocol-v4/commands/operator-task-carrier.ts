// T-749 / MODE2-38: publish the operator's exact bytes for a SAIPEN project.
//
// The Host is the only party that holds the original accepted operator payload.
// A mid-turn message reaches the model as a provider-facing system-reminder
// presentation, so without a Host carrier the model can only guess the text —
// the 2026-12-06 incident spent six minutes brute-forcing sha256 variants.
//
// This module writes the exact normalized bytes to a deterministic per-message
// file, seals the same bytes as a broker-backed host ingress (with the carrier
// path attached so a refusal names a runnable route), and never touches
// authority: the file is transport, the sealed origin remains the proof.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  operatorIngressCacheDir,
  operatorIngressRevocationFencePath,
  readOperatorIngressRevocationFence,
  revokeOperatorIngressReceipts,
  writeAtomicJsonFile,
  type OperatorIngressRevocationFailure,
  type OperatorIngressRevocationResult,
  type OperatorIngressRevocationStatus,
} from "./operator-ingress-revocation.js";

export {
  operatorIngressCacheDir,
  operatorIngressRevocationFencePath,
  readOperatorIngressRevocationFence,
  revokeOperatorIngressReceipts,
};
export type {
  OperatorIngressRevocationFailure,
  OperatorIngressRevocationResult,
  OperatorIngressRevocationStatus,
};
import {
  isRuntimeGeneratedGoalContinuationText,
  normalizeOperatorTaskText,
  operatorTaskCarrierRelativePath,
  operatorTaskStartRoute,
} from "@zcode/shared";
import {
  attemptOperatorIngress,
  type OperatorAutoIntakeResult,
  type OperatorIngressAttempt,
} from "./operator-ingress.js";
import { resolveSaipenHome } from "./continue-owner.js";
import { retryUnresolvedOperatorIngressRevocations } from "./operator-ingress-unresolved-retry.js";

/** Longest a carrier write + seal + machine intake may hold up one input admission. */
export const OPERATOR_TASK_PUBLISH_TIMEOUT_MS = 15_000;

/** Companion delivery receipt stored beside `operator-task.txt` (SAIHANDOFF XXIV §5/§7). */
export const OPERATOR_TASK_DELIVERY_FILE = "delivery.json";

/** SAIHANDOFF XXVII §7: the host-owned manifest of the message's exact attachments. */
export const OPERATOR_TASK_ATTACHMENTS_FILE = "attachments.json";

/**
 * One exact operator attachment, bound to this delivery. `ref` is the durable
 * artifact reference and `sha256` is the conservation promise the materializer
 * already verified; the manifest never fabricates either.
 */
export interface OperatorTaskAttachmentRecord {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
  previewRef?: string;
  sha256?: string;
}

export interface OperatorTaskAttachmentsManifest {
  schema: 1;
  message_id: string;
  delivery_id: string;
  digest: string;
  attachments: OperatorTaskAttachmentRecord[];
  updated_at: string;
}

export type OperatorTaskDeliveryState =
  | "pending_registration"
  | "registered"
  | "intake_committed"
  | "registration_failed"
  | "cancelled";

export interface OperatorTaskDeliveryRecord {
  schema: 1;
  message_id: string;
  delivery_id: string;
  /** T-752: monotonically increasing revision counter for edits to the same message. */
  revision: number;
  /** T-752: explicit revision identity binding message, revision number and payload digest. */
  revision_id: string;
  session_id: string | null;
  digest: string;
  carrier_path: string;
  state: OperatorTaskDeliveryState;
  ingress_id: string | null;
  sealed: boolean;
  ingress_state: string | null;
  ingress_detail: string | null;
  seal_code: string | null;
  disposition: string | null;
  receipt: string | null;
  source: string | null;
  ticket: string | null;
  amended: boolean;
  next_action: string | null;
  /** T-752: ingress receipts revoked on edit supersession or cancellation. */
  revoked_ingress_ids?: string[];
  /** SAIHANDOFF XXVII §7: exact attachments bound to this delivery's identity. */
  attachments?: OperatorTaskAttachmentRecord[];
  /** T-755: outcome of the authoritative revocation fence, distinct from cleanup. */
  revocation_status?: OperatorIngressRevocationStatus;
  revocation_admission_authoritative?: boolean;
  revocation_cleanup_complete?: boolean;
  revocation_failures?: OperatorIngressRevocationFailure[];
  updated_at: string;
}

export interface OperatorTaskProvenance {
  origin?: string | null;
  humanAuthored?: boolean | null;
}

export interface OperatorTaskCarrierPublication {
  path: string;
  deliveryPath: string;
  digest: string;
  revision: number;
  revisionId: string;
  revokedIngressIds: string[];
  route: string | null;
  ingress: OperatorIngressAttempt | null;
  delivery: OperatorTaskDeliveryRecord;
}

/** Absolute carrier path for one operator message inside a project. */
export function operatorTaskCarrierPath(projectPath: string, messageId: string): string {
  return join(projectPath, ...operatorTaskCarrierRelativePath(messageId).split("/"));
}

/** Absolute companion delivery-receipt path for one operator message. */
export function operatorTaskDeliveryPath(projectPath: string, messageId: string): string {
  return join(dirname(operatorTaskCarrierPath(projectPath, messageId)), OPERATOR_TASK_DELIVERY_FILE);
}

/** Absolute attachment-manifest path for one operator message. */
export function operatorTaskAttachmentsPath(projectPath: string, messageId: string): string {
  return join(dirname(operatorTaskCarrierPath(projectPath, messageId)), OPERATOR_TASK_ATTACHMENTS_FILE);
}

async function readExistingDelivery(path: string): Promise<OperatorTaskDeliveryRecord | null> {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<OperatorTaskDeliveryRecord>;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as OperatorTaskDeliveryRecord;
  } catch {
    return null;
  }
}

const writeAtomicJson = writeAtomicJsonFile;

export function hasSaipenProjectMemory(projectPath: string): boolean {
  // `.saipen0/` (SAIPEN 0.0.1) wins over the retired 8.x `.saipen/`.
  return Boolean(projectPath?.trim()) && !existsSync(join(projectPath, ".saipen0")) && existsSync(join(projectPath, ".saipen"));
}

/**
 * Publish the carrier for a REAL operator submission.
 *
 * Returns null (and writes nothing) when the project has no SAIPEN memory, the
 * text is empty, the provenance is not proven operator origin, or the text is a
 * runtime-generated goal continuation. A failure to seal still returns the
 * carrier + route: reachability is preserved, with `ingress.delivered=false`
 * making the missing authority explicit.
 */
export async function publishOperatorTaskCarrier(input: {
  projectPath: string;
  text: string;
  messageId: string;
  sessionId: string | null;
  provenance?: OperatorTaskProvenance | null;
  /** SAIHANDOFF XXVII §7: the accepted message's exact attachments. */
  attachments?: readonly OperatorTaskAttachmentRecord[];
  saipenRoot?: string | null;
  autoIntake?: boolean;
  midTurn?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  logger?: {
    info?(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  };
}): Promise<OperatorTaskCarrierPublication | null> {
  const projectPath = input.projectPath?.trim();
  const messageId = input.messageId?.trim();
  if (!projectPath || !messageId) return null;
  if (!hasSaipenProjectMemory(projectPath)) return null;
  const provenance = input.provenance;
  if (provenance?.origin !== "real_user" || provenance.humanAuthored !== true) {
    return null;
  }
  const text = normalizeOperatorTaskText(input.text);
  if (!text) return null;
  if (isRuntimeGeneratedGoalContinuationText(text)) {
    // A runtime reminder is never an operator submission. Sealing one is the
    // authority defect that produced the incident's bogus declared digest.
    input.logger?.warn?.("operator task carrier refused: runtime-generated continuation text", {
      messageId,
      sessionId: input.sessionId,
    });
    return null;
  }

  const path = operatorTaskCarrierPath(projectPath, messageId), deliveryPath = operatorTaskDeliveryPath(projectPath, messageId);
  const attachmentsPath = operatorTaskAttachmentsPath(projectPath, messageId);
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  // SAIHANDOFF XXVII §7: bind the exact attachment set to this delivery. The
  // materializer already proved each ref's bytes/sha256; this only records them.
  const attachmentRecords: OperatorTaskAttachmentRecord[] = (input.attachments ?? [])
    .filter(
      (entry) =>
        entry &&
        typeof entry.ref === "string" &&
        entry.ref.trim().length > 0 &&
        typeof entry.fileName === "string" &&
        entry.fileName.trim().length > 0,
    )
    .map((entry) => ({
      ref: entry.ref,
      fileName: entry.fileName,
      mime: typeof entry.mime === "string" && entry.mime ? entry.mime : "application/octet-stream",
      bytes: Number.isFinite(entry.bytes) && entry.bytes >= 0 ? entry.bytes : 0,
      ...(entry.previewRef?.trim() ? { previewRef: entry.previewRef } : {}),
      ...(entry.sha256?.trim() ? { sha256: entry.sha256 } : {}),
    }));
  const existingDelivery = await readExistingDelivery(deliveryPath);
  const existingFence = await readOperatorIngressRevocationFence(projectPath, messageId);
  if (existingDelivery?.state === "cancelled" || existingFence?.reason === "cancelled") {
    // T-752 / T-755: terminal cancellation fence — a cancelled message can
    // never be resurrected or re-sealed by a late/racing publish, even when the
    // delivery tombstone write failed but the authority fence survived.
    input.logger?.warn?.("operator task carrier refused: message already cancelled", {
      messageId,
      sessionId: input.sessionId,
    });
    return null;
  }
  const existingFencePath = operatorIngressRevocationFencePath(projectPath, messageId);
  if (!existingFence && existsSync(existingFencePath)) {
    // The fence exists but cannot be proven readable. Treat it as cancelled:
    // resurrecting a message whose authority record is damaged is the failure
    // this fence exists to prevent.
    input.logger?.warn?.("operator task carrier refused: revocation fence unreadable", {
      messageId,
      sessionId: input.sessionId,
      fencePath: existingFencePath,
    });
    return null;
  }
  const sameDigest = existingDelivery?.digest === digest;
  const priorRevision =
    typeof existingDelivery?.revision === "number" && existingDelivery.revision >= 1
      ? existingDelivery.revision
      : existingDelivery
        ? 1
        : 0;
  const revision = sameDigest ? Math.max(1, priorRevision) : priorRevision + 1;
  const revisionId = `${messageId}:r${revision}:${digest.slice(0, 12)}`;

  // T-752 / T-755: an edited revision must fence every older digest of this
  // message at the admission boundary BEFORE the new carrier is sealed. The
  // fence survives a failed receipt quarantine; if the fence itself cannot be
  // written, no new authority is published and the caller must retry.
  const revocation: OperatorIngressRevocationResult | null = !sameDigest
    ? await revokeOperatorIngressReceipts(projectPath, messageId, {
        reason: "superseded",
        keepDigest: digest,
        supersededByRevisionId: revisionId,
      })
    : null;
  const revokedIngressIds = revocation?.revokedIngressIds ?? [];
  const supersessionBlocked = revocation !== null && !revocation.admissionAuthoritative;
  if (supersessionBlocked) {
    input.logger?.warn?.("operator task carrier supersession refused: revocation fence unwritable", {
      messageId,
      revisionId,
      sessionId: input.sessionId,
      failures: revocation?.failures ?? [],
    });
  }

  const initialDelivery: OperatorTaskDeliveryRecord = {
    schema: 1,
    message_id: messageId,
    delivery_id: messageId,
    revision,
    revision_id: revisionId,
    session_id: input.sessionId,
    digest,
    carrier_path: path,
    state: "pending_registration",
    ingress_id: null,
    sealed: false,
    ingress_state: null,
    ingress_detail: null,
    seal_code: null,
    disposition: supersessionBlocked ? "SUPERSESSION_REVOCATION_INCOMPLETE" : "PENDING_REGISTRATION",
    receipt: null,
    source: null,
    ticket: null,
    amended: false,
    next_action: null,
    ...(attachmentRecords.length ? { attachments: attachmentRecords } : {}),
    ...(revokedIngressIds.length ? { revoked_ingress_ids: revokedIngressIds } : {}),
    ...(revocation
      ? {
          revocation_status: revocation.status,
          revocation_admission_authoritative: revocation.admissionAuthoritative,
          revocation_cleanup_complete: revocation.cleanupComplete,
          ...(revocation.failures.length ? { revocation_failures: revocation.failures } : {}),
        }
      : {}),
    updated_at: new Date().toISOString(),
  };
  try {
    await mkdir(dirname(path), { recursive: true });
    // Atomic replace: persist exact original bytes + durable pending marker
    // BEFORE attempting ingress registration so a crash between transport write
    // and registration remains recoverable without losing the operator's bytes.
    const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(staging, text, { encoding: "utf8" });
    await rename(staging, path);
    await writeAtomicJson(deliveryPath, initialDelivery);
    if (attachmentRecords.length > 0) {
      await writeAtomicJson(attachmentsPath, {
        schema: 1,
        message_id: messageId,
        delivery_id: messageId,
        digest,
        attachments: attachmentRecords,
        updated_at: new Date().toISOString(),
      } satisfies OperatorTaskAttachmentsManifest);
    }
  } catch (error) {
    // T-752: carrier write failed — never leave stale prior revision bytes on
    // disk under the new queue revision.
    await rm(path, { force: true }).catch(() => undefined);
    await rm(attachmentsPath, { force: true }).catch(() => undefined);
    await writeAtomicJson(deliveryPath, {
      ...initialDelivery,
      state: "registration_failed" as const,
      disposition: "CARRIER_WRITE_FAILED",
      ingress_detail: error instanceof Error ? error.message : String(error),
      updated_at: new Date().toISOString(),
    }).catch(() => undefined);
    input.logger?.warn?.("operator task carrier write failed", {
      messageId,
      revisionId,
      sessionId: input.sessionId,
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  // SAIHANDOFF XXIV §4/§5: the canonical SAIPEN home, never bare `projectPath`.
  const resolvedSaipenRoot = input.saipenRoot?.trim() || resolveSaipenHome(projectPath, input.env ?? process.env);

  let ingress: OperatorIngressAttempt | null = null;
  if (!supersessionBlocked) {
    try {
      ingress = await attemptOperatorIngress({
        text,
        messageId,
        sessionId: input.sessionId,
        projectPath,
        saipenRoot: resolvedSaipenRoot,
        carrierPath: path,
        revisionId,
        autoIntake: input.autoIntake === true,
        midTurn: input.midTurn === true,
        ...(input.env ? { env: input.env } : {}),
        timeoutMs: input.timeoutMs ?? OPERATOR_TASK_PUBLISH_TIMEOUT_MS,
      });
    } catch (error) {
      input.logger?.warn?.("operator task ingress seal failed", {
        messageId,
        revisionId,
        sessionId: input.sessionId,
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // T-752 / T-755: re-check the cancellation authority after the async ingress
  // hook finishes. The delivery tombstone can be lost to a crash; the fence is
  // written first and therefore remains the load-bearing record.
  const latestDelivery = await readExistingDelivery(deliveryPath);
  const latestFence = await readOperatorIngressRevocationFence(projectPath, messageId);
  if (latestDelivery?.state === "cancelled" || latestFence?.reason === "cancelled") {
    await revokeOperatorIngressReceipts(projectPath, messageId, { reason: "cancelled" });
    await rm(path, { force: true }).catch(() => undefined);
    await rm(attachmentsPath, { force: true }).catch(() => undefined);
    return null;
  }

  const autoIntake: OperatorAutoIntakeResult | null = ingress?.autoIntake ?? null;
  const committed = Boolean(ingress?.delivered && ingress?.sealed && autoIntake?.ok === true);
  const registered = Boolean(ingress?.delivered && ingress?.sealed);
  const delivery: OperatorTaskDeliveryRecord = {
    ...initialDelivery,
    state: committed
      ? "intake_committed"
      : registered
        ? "registered"
        : "registration_failed",
    ingress_id: ingress?.ingressId ?? null,
    sealed: ingress?.sealed === true,
    ingress_state: ingress?.state ?? null,
    ingress_detail: ingress?.detail ?? null,
    seal_code: ingress?.sealCode ?? null,
    disposition: committed
      ? (autoIntake?.disposition ?? "INTAKE_COMMITTED")
      : registered
        ? "REGISTERED"
        : supersessionBlocked
          ? "SUPERSESSION_REVOCATION_INCOMPLETE"
          : "PENDING_AUTHORITY",
    receipt: autoIntake?.receipt ?? null,
    source: autoIntake?.source ?? null,
    ticket: autoIntake?.ticket ?? null,
    amended: autoIntake?.amended === true,
    next_action: autoIntake?.next_action ?? null,
    updated_at: new Date().toISOString(),
  };
  try {
    await writeAtomicJson(deliveryPath, delivery);
  } catch (error) {
    input.logger?.warn?.("operator task delivery receipt write failed", {
      messageId,
      revisionId,
      sessionId: input.sessionId,
      deliveryPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Expose the manual `saipen start --file` route only for a sealed, uncommitted ingress.
  const route = registered && !committed ? operatorTaskStartRoute(path) : null;
  input.logger?.info?.("operator task carrier published", {
    messageId,
    revision,
    revisionId,
    sessionId: input.sessionId,
    digest,
    path,
    deliveryPath,
    deliveryState: delivery.state,
    route,
    sealed: ingress?.sealed === true,
    ingressId: ingress?.ingressId ?? null,
    ingressState: ingress?.state ?? null,
    revokedIngressCount: revokedIngressIds.length,
    receipt: delivery.receipt,
    ticket: delivery.ticket,
  });
  return {
    path,
    deliveryPath,
    digest,
    revision,
    revisionId,
    revokedIngressIds,
    route,
    ingress,
    delivery,
  };
}

/**
 * Revoke a cancelled message's transport carrier AND every retained SAIPEN
 * ingress cache receipt for that message, writing a terminal `cancelled`
 * tombstone so a racing publish cannot resurrect it.
 */
export async function removeOperatorTaskCarrier(
  projectPath: string,
  messageId: string,
): Promise<{
  revokedIngressIds: string[];
  revocation: OperatorIngressRevocationResult | null;
  carrierRemoved: boolean;
}> {
  if (!projectPath?.trim() || !messageId?.trim()) {
    return { revokedIngressIds: [], revocation: null, carrierRemoved: false };
  }
  await retryUnresolvedOperatorIngressRevocations(projectPath).catch(() => null);
  const path = operatorTaskCarrierPath(projectPath, messageId), deliveryPath = operatorTaskDeliveryPath(projectPath, messageId);
  const existing = await readExistingDelivery(deliveryPath);
  const revocation = await revokeOperatorIngressReceipts(projectPath, messageId, {
    reason: "cancelled",
  });
  const revokedIngressIds = revocation.revokedIngressIds;
  let carrierRemoved = false;
  try {
    await rm(path, { force: true });
    await rm(operatorTaskAttachmentsPath(projectPath, messageId), { force: true }).catch(() => undefined);
    carrierRemoved = true;
  } catch {
    // The authority fence still refuses this message; the caller reports the
    // incomplete transport cleanup separately from the authority verdict.
  }
  if (hasSaipenProjectMemory(projectPath) || existing) {
    const tombstone: OperatorTaskDeliveryRecord = {
      schema: 1,
      message_id: messageId,
      delivery_id: messageId,
      revision: existing?.revision ?? 1,
      revision_id: existing?.revision_id ?? `${messageId}:cancelled`,
      session_id: existing?.session_id ?? null,
      digest: existing?.digest ?? "",
      carrier_path: path,
      state: "cancelled",
      ingress_id: null,
      sealed: false,
      ingress_state: null,
      ingress_detail: revocation.admissionAuthoritative
        ? "cancelled before delivery"
        : "cancelled locally; authority revocation fence was not written",
      seal_code: null,
      disposition: "CANCELLED",
      receipt: null,
      source: null,
      ticket: null,
      amended: false,
      next_action: null,
      ...(revokedIngressIds.length ? { revoked_ingress_ids: revokedIngressIds } : {}),
      revocation_status: revocation.status,
      revocation_admission_authoritative: revocation.admissionAuthoritative,
      revocation_cleanup_complete: revocation.cleanupComplete,
      ...(revocation.failures.length ? { revocation_failures: revocation.failures } : {}),
      updated_at: new Date().toISOString(),
    };
    await writeAtomicJson(deliveryPath, tombstone).catch(() => undefined);
  }
  return { revokedIngressIds, revocation, carrierRemoved };
}

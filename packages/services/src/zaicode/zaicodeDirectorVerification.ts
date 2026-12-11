import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ZaicodeDirectorVerificationReceipt } from "@zcode/shared";

const RECEIPT_REL_PATHS = [
  join(".zaicode", "director-verification.json"),
  join(".saipen", "director-verification.json"),
] as const;

const VALID_WORK_TYPES = new Set([
  "IMPLEMENTATION_WORK",
  "AUDIT_ONLY",
  "DOCUMENTATION",
  "CONFIGURATION",
  "NO_CHANGE_VERIFICATION",
  "BUG_INVALIDATED",
  "EXTERNAL_DEPENDENCY",
]);

/**
 * Read a provenance-backed Director verification receipt from disk (D3).
 *
 * Fail-closed: returns null when absent, malformed, lacking provenance, or
 * bound to a different sourceIdentity. Never fabricates passing evidence.
 */
export async function readWorkspaceVerificationReceipt(
  workspacePath: string,
  sourceIdentity: string,
): Promise<ZaicodeDirectorVerificationReceipt | null> {
  if (!workspacePath || !sourceIdentity) return null;
  for (const rel of RECEIPT_REL_PATHS) {
    const file = join(workspacePath, rel);
    if (!existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.sourceIdentity !== sourceIdentity) continue;
    if (typeof obj.testsPassed !== "boolean") continue;
    if (typeof obj.recordedAt !== "string" || !obj.recordedAt.trim()) continue;
    if (
      !Array.isArray(obj.provenance) ||
      obj.provenance.length === 0 ||
      !obj.provenance.every((entry) => typeof entry === "string" && entry.trim().length > 0)
    ) {
      continue;
    }
    const workType =
      typeof obj.workType === "string" && VALID_WORK_TYPES.has(obj.workType)
        ? (obj.workType as ZaicodeDirectorVerificationReceipt["workType"])
        : undefined;
    return {
      sourceIdentity,
      testsPassed: obj.testsPassed,
      buildMatches: typeof obj.buildMatches === "boolean" ? obj.buildMatches : null,
      ticketTerminal: typeof obj.ticketTerminal === "boolean" ? obj.ticketTerminal : null,
      provenance: obj.provenance as string[],
      ...(workType ? { workType } : {}),
      ...(typeof obj.testReceiptRef === "string" ? { testReceiptRef: obj.testReceiptRef } : {}),
      ...(typeof obj.buildReceiptRef === "string" ? { buildReceiptRef: obj.buildReceiptRef } : {}),
      ...(typeof obj.packagedReceiptRef === "string" ? { packagedReceiptRef: obj.packagedReceiptRef } : {}),
      ...(typeof obj.ticketId === "string" ? { ticketId: obj.ticketId } : {}),
      ...(typeof obj.packagedAcceptanceRequired === "boolean"
        ? { packagedAcceptanceRequired: obj.packagedAcceptanceRequired }
        : {}),
      ...(typeof obj.packagedAcceptancePassed === "boolean"
        ? { packagedAcceptancePassed: obj.packagedAcceptancePassed }
        : {}),
      ...(Array.isArray(obj.verifiedCriteria)
        ? { verifiedCriteria: obj.verifiedCriteria.filter((v): v is string => typeof v === "string") }
        : {}),
      ...(Array.isArray(obj.blockers)
        ? { blockers: obj.blockers.filter((v): v is string => typeof v === "string") }
        : {}),
    };
  }
  return null;
}

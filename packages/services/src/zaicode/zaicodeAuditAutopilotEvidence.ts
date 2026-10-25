import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  validateZaicodeAuditArtifact,
  type ZaicodeAuditAutopilotFoundFinding,
  type ZaicodeAuditCampaign,
} from "@zcode/shared";
import { createHash } from "node:crypto";

/**
 * Re-derive one finished audit's evidence from the artifacts it saved.
 *
 * The audit campaign persists only a finding COUNT, so ticket identities are
 * read back through the same canonical validator the campaign used. Reusing it
 * is deliberate: a second parser here could accept a report the gate rejected,
 * and the parent would then dispatch a repair for a defect no gate verified.
 *
 * The saved digest is compared against the bytes on disk, so a report edited
 * after the campaign validated it is refused here rather than handed upward as
 * evidence. Every refusal is a block: a wave that cannot be re-proven is never
 * silently treated as clean.
 */

/** What a finished audit proved, or why it cannot be read as evidence. */
export type AuditAutopilotEvidence =
  | { kind: "waiting" }
  | {
      kind: "blocked";
      reason: string;
      /**
       * Set only for the one block that a bounded re-dispatch can repair: the
       * campaign is stopped at a wave that validated nothing AND has no report
       * on disk. Everything else (a cancelled campaign, an edited artifact, a
       * report that exists but fails its gate) is a real stop and must never be
       * retried automatically -- re-running a wave whose output was rejected
       * would hide the rejection instead of resolving it.
       */
      recoverable?: {
        waveId: "core" | "second" | "performance";
        /** The dispatch whose output never landed; the budget is counted from here. */
        attempt: number;
      };
    }
  | {
      kind: "audited";
      waveArtifacts: Record<string, string>;
      combinedSha256: string;
      findings: ZaicodeAuditAutopilotFoundFinding[];
    };

export interface AuditAutopilotEvidenceDeps {
  readReport(campaignId: string, waveId: string): Promise<string | null>;
}

export async function readAuditAutopilotEvidence(
  audit: ZaicodeAuditCampaign,
  deps: AuditAutopilotEvidenceDeps,
): Promise<AuditAutopilotEvidence> {
  if (audit.status === "cancelled") {
    return { kind: "blocked", reason: "the audit campaign was cancelled" };
  }
  if (audit.status === "blocked") {
    const rejected = audit.waves.find((wave) => wave.rejectReason)?.rejectReason;
    // Only a wave that produced NO file is repairable by re-dispatching it: the
    // inspector did the work and the finalization step never landed. A wave
    // whose report exists but was rejected must not be retried -- a second run
    // would either reproduce the same rejection or, worse, pass with different
    // text and bury the reason the gate refused the first one.
    //
    // `rejectReason` cannot decide this: the service stores the validator's
    // human detail there, not its reason code. The artifact is the only honest
    // source, so the file is read here rather than inferred from a string.
    const stuck = audit.waves[audit.currentWaveIndex];
    const known = stuck
      ? ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((wave) => wave.id === stuck.waveId)
      : undefined;
    const landed = stuck ? await deps.readReport(audit.campaignId, stuck.waveId) : null;
    const nothingLanded = landed === null || landed.trim().length === 0;
    return {
      kind: "blocked",
      reason: rejected ?? "the audit campaign is blocked",
      ...(stuck && known && !stuck.resultSha256 && nothingLanded
        ? { recoverable: { waveId: known.id, attempt: stuck.attempt ?? 0 } }
        : {}),
    };
  }
  if (audit.status !== "complete") return { kind: "waiting" };

  const waveArtifacts: Record<string, string> = {};
  const findings: ZaicodeAuditAutopilotFoundFinding[] = [];
  let predecessor: string | undefined;

  for (const wave of ZAICODE_AUDIT_QUICK3_PROFILE.waves) {
    const saved = audit.waves.find((entry) => entry.waveId === wave.id);
    if (!saved?.resultSha256) {
      return { kind: "blocked", reason: `the ${wave.id} wave saved no artifact digest` };
    }
    const text = await deps.readReport(audit.campaignId, wave.id);
    if (text === null) return { kind: "blocked", reason: `the ${wave.id} artifact is missing from disk` };
    // The digest is the campaign's own record of what it validated. Checking it
    // against the bytes read now means a report edited after the fact is
    // refused here instead of being handed to the parent as evidence.
    if (sha256Hex(text) !== saved.resultSha256) {
      return { kind: "blocked", reason: `the ${wave.id} artifact changed after the campaign validated it` };
    }
    const verdict = validateZaicodeAuditArtifact(text, {
      projectName: audit.projectName,
      runId: audit.runId ?? "",
      waveId: wave.id,
      ...(predecessor ? { predecessorSha256: predecessor } : {}),
      artifactSha256: saved.resultSha256,
      artifactExists: true,
    });
    if (!verdict.valid) {
      return { kind: "blocked", reason: `the ${wave.id} artifact no longer passes its gate: ${verdict.detail}` };
    }
    waveArtifacts[wave.id] = saved.resultSha256;
    predecessor = saved.resultSha256;
    for (const ticket of verdict.tickets) findings.push({ waveId: wave.id, ticket });
  }

  const combinedSha256 = audit.combined?.sha256;
  if (!combinedSha256) {
    return { kind: "blocked", reason: "the campaign is complete without a combined handoff" };
  }
  return { kind: "audited", waveArtifacts, combinedSha256, findings };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
